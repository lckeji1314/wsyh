import { App, Button, Select } from "antd";
import { Check, Images, Trash2, Upload, ZoomIn } from "lucide-react";
import { useRef, useState } from "react";
import { resourceStorageKey } from "@/services/api/resources";
import { CachedResourceImage } from "@/components/cached-resource-image";
import { AppModal } from "@/components/ui/product/app-modal/app-modal";
import type { EcommerceReference } from "@/services/api/ecommerce";
import { commerceModelCatalog, commerceModelById, type CommerceModelProfile } from "./model-catalog";
import "./model-picker.css";

type Props = {
    references: EcommerceReference[];
    primaryId?: string;
    uploading: boolean;
    onUpload: (files: FileList | null) => void;
    onAddCatalog: (profile: CommerceModelProfile) => Promise<void>;
    onRemove: (resourceId: string) => void;
    onPrimary: (resourceId: string) => void;
};

function CatalogImage({ item, preview = false }: { item: CommerceModelProfile; preview?: boolean }) {
    const [state, setState] = useState<"loading" | "ready" | "error">("loading");
    return (
        <span className="ecommerce-catalog-picture">
            {state !== "ready" && <span>{state === "loading" ? "正在加载三视图…" : "图片暂时无法预览"}</span>}
            <img
                src={item.image}
                alt={`${item.name}三视图及细节`}
                loading={preview ? "eager" : "lazy"}
                fetchPriority={preview ? "high" : "low"}
                decoding="async"
                className={preview ? "ecommerce-model-preview" : undefined}
                onLoad={() => setState("ready")}
                onError={() => setState("error")}
            />
        </span>
    );
}

export function EcommerceModelPicker({ references, primaryId, uploading, onUpload, onAddCatalog, onRemove, onPrimary }: Props) {
    const { message } = App.useApp();
    const fileInput = useRef<HTMLInputElement>(null);
    const [open, setOpen] = useState(false);
    const [preview, setPreview] = useState<CommerceModelProfile | null>(null);
    const [kind, setKind] = useState("all");
    const [gender, setGender] = useState("all");
    const [age, setAge] = useState("all");
    const [country, setCountry] = useState("all");
    const [adding, setAdding] = useState("");
    const locked = uploading || Boolean(adding);
    const primary = references.find((item) => item.resourceId === primaryId) ?? references[0];
    const selected = (item: CommerceModelProfile) => references.some((ref) => ref.catalogId === item.id);
    const visible = commerceModelCatalog.filter((item) => (kind === "all" || item.kind === kind) && (gender === "all" || item.gender === gender) && (age === "all" || item.age === age) && (country === "all" || item.country === country));
    const add = async (profile: CommerceModelProfile) => {
        if (locked || selected(profile)) return;
        setAdding(profile.id);
        try {
            await onAddCatalog(profile);
            setPreview(null);
        } catch (cause) {
            message.error(cause instanceof Error && cause.name === "TimeoutError" ? "读取模特图超时，请检查网络后重试" : cause instanceof Error ? cause.message : "添加模特失败");
        } finally {
            setAdding("");
        }
    };
    return (
        <section className="ecommerce-model-picker" aria-label="模特参考图" aria-busy={locked}>
            <div className="ecommerce-model-heading">
                <Button icon={<Images size={15} />} disabled={locked} onClick={() => setOpen(true)}>
                    内置模特库 · {commerceModelCatalog.length}
                </Button>
                <Button icon={<Upload size={15} />} disabled={locked} onClick={() => fileInput.current?.click()}>
                    上传模特图
                </Button>
                <input
                    ref={fileInput}
                    type="file"
                    hidden
                    aria-label="上传模特参考图"
                    accept="image/png,image/jpeg,image/webp"
                    multiple
                    disabled={locked}
                    onChange={(event) => {
                        onUpload(event.target.files);
                        event.target.value = "";
                    }}
                />
            </div>
            {references.length ? (
                <div className="ecommerce-model-refs">
                    {references.map((ref) => {
                        const name = ref.name || commerceModelById(ref.catalogId)?.name || "自定义模特";
                        return (
                            <div className="ecommerce-model-ref" key={ref.resourceId}>
                                <div className="ecommerce-model-ref-thumb">
                                    <CachedResourceImage storageKey={resourceStorageKey(ref.resourceId)} alt={name} variant="thumbnail" loading="lazy" decoding="async" fallback={<span>无预览</span>} loadingFallback={<span>读取中</span>} />
                                </div>
                                <div className="ecommerce-model-ref-info">
                                    <strong title={name}>{name}</strong>
                                    <span>{ref === primary ? "主模特" : "辅助模特"}</span>
                                </div>
                                {ref !== primary && (
                                    <Button size="small" disabled={locked} aria-label={`将 ${name} 设为主模特`} onClick={() => onPrimary(ref.resourceId)}>
                                        设为主模特
                                    </Button>
                                )}
                                <Button type="text" disabled={locked} aria-label={`移除 ${name}`} icon={<Trash2 size={15} />} onClick={() => onRemove(ref.resourceId)} />
                            </div>
                        );
                    })}
                </div>
            ) : (
                <p className="ecommerce-model-hint">未指定模特时，Agent 会为整套图片设计统一的人物形象。</p>
            )}
            <AppModal title="内置模特库" open={open} onCancel={() => setOpen(false)} footer={<Button onClick={() => setOpen(false)}>完成</Button>} width={960} centered>
                <p className="ecommerce-model-hint">首位选中的人物为主模特，可在创作面板更换。辅助模特仅用于多人画面。</p>
                <div className="ecommerce-model-filters">
                    <Select
                        aria-label="角色类型"
                        value={kind}
                        onChange={setKind}
                        options={[
                            { value: "all", label: "真人与假人" },
                            { value: "person", label: "真人模特" },
                            { value: "mannequin", label: "服装假人" },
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
                    <Select aria-label="国家和地区" value={country} onChange={setCountry} options={[{ value: "all", label: "全部市场" }, ...[...new Set(commerceModelCatalog.map((item) => item.country))].map((value) => ({ value, label: value }))]} />
                </div>
                <div className="ecommerce-model-grid">
                    {!visible.length && <p className="ecommerce-model-hint">暂无符合条件的模特，请调整筛选条件。</p>}
                    {visible.map((item) => {
                        const chosen = selected(item);
                        return (
                            <article className="ecommerce-model-card" key={item.id}>
                                <button type="button" className="ecommerce-model-image-open" aria-label={`放大查看 ${item.name}`} onClick={() => setPreview(item)}>
                                    <CatalogImage item={item} />
                                    <ZoomIn size={24} />
                                </button>
                                <div className="ecommerce-model-card-actions">
                                    <div>
                                        <strong>{item.name}</strong>
                                        <small>{item.description}</small>
                                    </div>
                                    <Button icon={chosen ? <Check size={14} /> : undefined} loading={adding === item.id} disabled={chosen || locked} onClick={() => void add(item)}>
                                        {chosen ? "已选定" : adding === item.id ? "添加中" : "选定"}
                                    </Button>
                                </div>
                            </article>
                        );
                    })}
                </div>
            </AppModal>
            <AppModal
                title={preview?.name || "模特预览"}
                open={Boolean(preview)}
                onCancel={() => setPreview(null)}
                footer={
                    preview ? (
                        <Button type="primary" disabled={locked || selected(preview)} loading={adding === preview.id} onClick={() => void add(preview)}>
                            {selected(preview) ? "已选定" : adding === preview.id ? "正在添加模特…" : "选定此模特"}
                        </Button>
                    ) : null
                }
                width={1120}
                centered
            >
                {preview ? <CatalogImage key={preview.id} item={preview} preview /> : null}
            </AppModal>
        </section>
    );
}
