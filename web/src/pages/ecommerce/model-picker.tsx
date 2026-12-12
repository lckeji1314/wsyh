import { App, Button, Select } from "antd";
import { Check, Sparkles, UserRound, X, ZoomIn } from "lucide-react";
import { useMemo, useState } from "react";
import { AppModal } from "@/components/ui/product/app-modal/app-modal";
import type { EcommerceDraft, EcommerceReference } from "@/services/api/ecommerce";
import { commerceModelCatalog, suggestCommerceModel, type CommerceModelProfile } from "./model-catalog";
import "./model-picker.css";

type CatalogModalProps = {
    open: boolean;
    draft: EcommerceDraft;
    references: EcommerceReference[];
    addingId?: string;
    disabled?: boolean;
    onClose: () => void;
    onSelect: (profile: CommerceModelProfile) => Promise<void>;
};

export function CommerceModelCatalogModal({ open, draft, references, addingId = "", disabled = false, onClose, onSelect }: CatalogModalProps) {
    const { message } = App.useApp();
    const [preview, setPreview] = useState<CommerceModelProfile | null>(null);
    const [kind, setKind] = useState("all");
    const [gender, setGender] = useState("all");
    const [age, setAge] = useState("all");
    const [country, setCountry] = useState("all");

    const suggested = useMemo(() => suggestCommerceModel(draft), [draft]);
    const visible = useMemo(
        () => commerceModelCatalog.filter((item) => (kind === "all" || item.kind === kind) && (gender === "all" || item.gender === gender) && (age === "all" || item.age === age) && (country === "all" || item.country === country)),
        [age, country, gender, kind],
    );
    const countries = useMemo(() => [...new Set(commerceModelCatalog.map((item) => item.country))], []);

    const pick = async (profile: CommerceModelProfile) => {
        if (references.some((ref) => ref.catalogId === profile.id)) return;
        try {
            await onSelect(profile);
            message.success(`已选定模特「${profile.name}」`);
        } catch (cause) {
            message.error(cause instanceof Error ? cause.message : "添加内置模特失败");
        }
    };

    const suggestedSelected = references.some((ref) => ref.catalogId === suggested.id);
    const busy = disabled || Boolean(addingId);

    return (
        <>
            <AppModal
                flush
                open={open}
                onCancel={() => {
                    if (!addingId) onClose();
                }}
                footer={null}
                title={null}
                closable={false}
                centered
                width="min(1040px, calc(100vw - 24px))"
                className="ecommerce-model-modal"
            >
                <section className="ecommerce-model-dialog" aria-label="官方内置模特库">
                    <header className="ecommerce-model-dialog-head">
                        <div className="ecommerce-model-dialog-title">
                            <span className="ecommerce-model-dialog-eyebrow">OFFICIAL MODEL CATALOG</span>
                            <h2>官方内置模特库 · 三视图与细节</h2>
                            <p>内置 14 套覆盖中国、欧美、日本、印度市场的真人模特与服装陈列假人（16:9 正侧背及细节），可多选设为主/辅模特。</p>
                        </div>
                        <button type="button" className="ecommerce-model-dialog-close" aria-label="关闭官方模特库" disabled={Boolean(addingId)} onClick={onClose}>
                            <X size={18} />
                        </button>
                    </header>

                    <div className="ecommerce-model-recommend">
                        <div className="ecommerce-model-recommend-copy">
                            <Sparkles size={14} aria-hidden="true" />
                            <span>
                                根据当前商品与目标语种智能推荐：<strong>{suggested.name}</strong>（{suggested.description}）
                            </span>
                        </div>
                        <Button
                            size="small"
                            type={suggestedSelected ? "default" : "primary"}
                            icon={suggestedSelected ? <Check size={13} /> : undefined}
                            loading={addingId === suggested.id}
                            disabled={suggestedSelected || busy}
                            onClick={() => void pick(suggested)}
                        >
                            {suggestedSelected ? "已选推荐模特" : "选用推荐模特"}
                        </Button>
                    </div>

                    <div className="ecommerce-model-filters">
                        <Select
                            aria-label="角色类型"
                            value={kind}
                            onChange={setKind}
                            options={[
                                { value: "all", label: "真人与假人（全部）" },
                                { value: "person", label: "真人商业模特" },
                                { value: "mannequin", label: "服装陈列假人" },
                            ]}
                        />
                        <Select
                            aria-label="性别"
                            value={gender}
                            onChange={setGender}
                            options={[
                                { value: "all", label: "不限性别" },
                                { value: "female", label: "女" },
                                { value: "male", label: "男" },
                            ]}
                        />
                        <Select
                            aria-label="年龄"
                            value={age}
                            onChange={setAge}
                            options={[
                                { value: "all", label: "不限年龄" },
                                { value: "child", label: "儿童" },
                                { value: "adult", label: "成人" },
                                { value: "mature", label: "银发" },
                            ]}
                        />
                        <Select aria-label="国家和地区" value={country} onChange={setCountry} options={[{ value: "all", label: "全部市场" }, ...countries.map((value) => ({ value, label: value }))]} />
                    </div>

                    <div className="ecommerce-model-scroll" data-canvas-wheel-scroll>
                        {visible.length ? (
                            <div className="ecommerce-model-grid">
                                {visible.map((item) => {
                                    const selected = references.some((ref) => ref.catalogId === item.id);
                                    const isRecommended = item.id === suggested.id;
                                    return (
                                        <article className={`ecommerce-model-card${selected ? " is-selected" : ""}`} key={item.id}>
                                            <div className="ecommerce-model-card-image">
                                                <button type="button" className="ecommerce-model-image-open" aria-label={`放大查看 ${item.name}`} onClick={() => setPreview(item)}>
                                                    <img src={item.image} alt={`${item.name}三视图及细节`} loading="lazy" decoding="async" />
                                                </button>
                                                <div className="ecommerce-model-badges">
                                                    <span className="ecommerce-model-tag">{item.kind === "mannequin" ? "陈列假人" : `${item.country} · 真人`}</span>
                                                    {isRecommended ? <span className="ecommerce-model-tag is-accent">推荐</span> : null}
                                                    {selected ? <span className="ecommerce-model-tag is-selected">已选</span> : null}
                                                </div>
                                            </div>
                                            <div className="ecommerce-model-card-body">
                                                <div className="ecommerce-model-card-info">
                                                    <strong>{item.name}</strong>
                                                    <small>{item.description}</small>
                                                </div>
                                                <div className="ecommerce-model-card-btns">
                                                    <Button size="small" icon={<ZoomIn size={13} />} onClick={() => setPreview(item)}>
                                                        大图
                                                    </Button>
                                                    <Button
                                                        size="small"
                                                        type={selected ? "default" : "primary"}
                                                        icon={selected ? <Check size={13} /> : <UserRound size={13} />}
                                                        loading={addingId === item.id}
                                                        disabled={selected || busy}
                                                        onClick={() => void pick(item)}
                                                    >
                                                        {selected ? "已选定" : "选定"}
                                                    </Button>
                                                </div>
                                            </div>
                                        </article>
                                    );
                                })}
                            </div>
                        ) : (
                            <div className="ecommerce-model-empty">
                                <p>当前筛选条件下没有匹配的内置模特</p>
                                <Button
                                    size="small"
                                    onClick={() => {
                                        setKind("all");
                                        setGender("all");
                                        setAge("all");
                                        setCountry("all");
                                    }}
                                >
                                    重置筛选条件
                                </Button>
                            </div>
                        )}
                    </div>

                    <footer className="ecommerce-model-dialog-foot">
                        <span>
                            已绑定 {references.length} 位模特参考{references.length ? "（可在右侧点击切换主模特）" : ""}
                        </span>
                        <Button type="primary" disabled={Boolean(addingId)} onClick={onClose}>
                            完成
                        </Button>
                    </footer>
                </section>
            </AppModal>

            <AppModal
                open={Boolean(preview)}
                title={preview ? `${preview.name} · 三视图与面部细节` : "模特预览"}
                onCancel={() => setPreview(null)}
                centered
                width="min(1080px, calc(100vw - 24px))"
                footer={
                    preview ? (
                        <div className="ecommerce-model-preview-foot">
                            <span>{preview.description}</span>
                            <div>
                                <Button onClick={() => setPreview(null)}>关闭</Button>
                                <Button
                                    type={references.some((ref) => ref.catalogId === preview.id) ? "default" : "primary"}
                                    icon={references.some((ref) => ref.catalogId === preview.id) ? <Check size={14} /> : undefined}
                                    disabled={references.some((ref) => ref.catalogId === preview.id) || busy}
                                    loading={addingId === preview.id}
                                    onClick={() => void pick(preview)}
                                >
                                    {references.some((ref) => ref.catalogId === preview.id) ? "已选定" : "选定此模特"}
                                </Button>
                            </div>
                        </div>
                    ) : null
                }
            >
                {preview ? <img className="ecommerce-model-preview" src={preview.image} alt={`${preview.name}正面、侧面、背面和细节`} /> : null}
            </AppModal>
        </>
    );
}
