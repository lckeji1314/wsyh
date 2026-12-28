import { useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { App, Button, Input, Popconfirm, Select, Spin } from "antd";
import { ArrowRight, BookMarked, Clapperboard, Copy, FileText, History, Image as ImageIcon, Layers, Pencil, Plus, RotateCcw, Save, Search, Trash2 } from "lucide-react";
import { CollectionToolbar } from "@/components/layout/collection-toolbar";
import { ListSearchInput } from "@/components/ui/base/list-search-input";
import { SegmentedControl } from "@/components/ui/base/segmented-control";
import { Callout } from "@/components/ui/product/callout";
import { EmptyState } from "@/components/ui/product/empty-state";
import { fillTemplatePlan, isTemplate, reusableTemplate, templateIssue, templateSnapshot } from "@/lib/remake/templates";
import type { RemakeDraft, RemakePlan, RemakeTemplate } from "@/lib/remake/types";
import { getActiveUserScope } from "@/lib/user-scope";
import { deleteCreativeRecord, listCreativeRecords, listCreativeVersions, saveCreativeRecord, type CreativeRecord } from "@/services/api/creative-library";
import { ProductInputs } from "./asset-input";
import "./templates.css";

type RecordItem = CreativeRecord<RemakeTemplate>;
type Product = { resourceId: string; name: string };
type Props = {
    draft?: RemakeDraft;
    startSaving?: boolean;
    onUse: (draft: RemakeDraft) => void;
    onBatch: (batch: { templates: RecordItem[]; products: Product[] }) => void;
    initial?: { templateIds: string[]; products: Product[] };
};
type Editor = { name: string; template: RemakeTemplate; base?: RecordItem };
type Fields = Record<string, string>;

const labels = { image: "图片", video: "视频", text: "文案" };
const icons = { image: ImageIcon, video: Clapperboard, text: FileText };
const slotSuggestions = ["商品", "角色", "场景", "主体", "风格", "主题"];
const messageOf = (err: unknown) => (err instanceof Error ? err.message : "操作未完成，请稍后重试");

function describe(plan: RemakePlan) {
    const count = plan.shots.length;
    if (plan.kind === "video") {
        const duration = plan.shots.reduce((total, item) => total + (item.durationMs ?? item.endMs - item.startMs), 0);
        return [count ? count + " 镜" : "视频", duration ? Number((duration / 1000).toFixed(3)) + " 秒" : ""].filter(Boolean).join(" · ");
    }
    return count ? count + (plan.kind === "image" ? " 张" : " 段") : labels[plan.kind];
}

function startEditor(draft: RemakeDraft): Editor {
    const template = templateSnapshot(draft);
    return { name: labels[template.kind] + " · " + template.plan.summary, template };
}

function validRecord(record: RecordItem) {
    return record?.kind === "template" && typeof record.name === "string" && isTemplate(record.data) && Boolean(record.id) && Number.isSafeInteger(record.version) && record.version > 0;
}

function TemplateList({ items, selected, disabled, onSelect }: { items: RecordItem[]; selected?: string; disabled: boolean; onSelect: (id: string) => void }) {
    return (
        <aside className="rm-template-nav" aria-label="复刻模板列表">
            <div className="rm-template-list">
                {items.map((row) => {
                    const { kind, plan, slots } = row.data;
                    const Icon = icons[kind];
                    const count = plan.shots.length;
                    const unit = kind === "video" ? "镜" : kind === "image" ? "张" : "段";
                    return (
                        <button key={row.id} type="button" disabled={disabled} aria-pressed={selected === row.id} className="rm-template-item" onClick={() => onSelect(row.id)}>
                            <span className="rm-template-icon">
                                <Icon size={18} aria-hidden />
                            </span>
                            <span className="rm-template-copy">
                                <strong title={row.name}>{row.name}</strong>
                                <small>
                                    {labels[kind]}
                                    {count ? " · " + count + " " + unit : ""} · {slots.length} 个变量
                                </small>
                            </span>
                            <span className="rm-template-version-tag">v{row.version}</span>
                        </button>
                    );
                })}
            </div>
        </aside>
    );
}

function slotIssue(keys: string[], values: Fields) {
    if (keys.some((key) => !Object.hasOwn(values, key) || !values[key].trim())) return "请填写所有替换内容";
    if (keys.some((key) => /{{|}}/.test(values[key]))) return "替换内容中不能再包含变量";
    return "";
}

function SlotFields({ keys, values, onChange }: { keys: string[]; values: Fields; onChange: (values: Fields) => void }) {
    if (!keys.length) return null;
    return (
        <div className="rm-template-fields">
            {keys.map((key) => (
                <label className="rm-template-label" key={key}>
                    <span>{key}</span>
                    <Input aria-label={"替换" + key} value={Object.hasOwn(values, key) ? values[key] : ""} placeholder={"填写新的" + key} allowClear onChange={(event) => onChange({ ...values, [key]: event.target.value })} />
                </label>
            ))}
        </div>
    );
}

function Preview({ plan }: { plan: RemakePlan }) {
    return (
        <div className="rm-template-preview">
            <p>{plan.prompt}</p>
            {plan.style && <p className="rm-template-note">{plan.style}</p>}
            {plan.continuity && <p className="rm-template-note">{plan.continuity}</p>}
            {plan.shots.length > 0 && (
                <details open>
                    <summary>
                        {plan.kind === "video" ? "分镜节奏" : plan.kind === "image" ? "逐图构图" : "文案结构"} · {describe(plan)}
                    </summary>
                    <ol className="rm-template-shots">
                        {plan.shots.map((shot, i) => (
                            <li key={shot.id + "-" + i}>
                                <span>{String(i + 1).padStart(2, "0")}</span>
                                <p>{shot.prompt}</p>
                                {shot.durationMs ? <small>{shot.durationMs / 1000} 秒</small> : null}
                            </li>
                        ))}
                    </ol>
                </details>
            )}
        </div>
    );
}

function TemplateEditor({ editor, busy, onCancel, onSave }: { editor: Editor; busy: boolean; onCancel: () => void; onSave: (value: Editor) => void }) {
    const [name, setName] = useState(editor.name);
    const [plan, setPlan] = useState(editor.template.plan);
    const [target, setTarget] = useState(-1);
    const template = reusableTemplate({ ...editor.template, plan });
    const issue = templateIssue(name, template);
    const changePrompt = (index: number, prompt: string) => {
        setPlan((current) => {
            if (index === -1) return { ...current, prompt };
            if (index === -2) return { ...current, style: prompt };
            if (index === -3) return { ...current, continuity: prompt };
            return { ...current, shots: current.shots.map((s, i) => (i === index ? { ...s, prompt } : s)) };
        });
    };
    const insert = (key: string) => {
        const text = target === -1 ? plan.prompt : target === -2 ? (plan.style ?? "") : target === -3 ? (plan.continuity ?? "") : plan.shots[target].prompt;
        changePrompt(target, text + " {{" + key + "}}");
    };
    return (
        <div className="rm-template-panel">
            <div className="rm-template-row rm-template-title">
                <h3>{editor.base ? "编辑模板" : "保存为模板"}</h3>
                <span className="rm-template-note">{describe(plan)}</span>
            </div>
            <p className="rm-template-note">将商品、人物和本次文案换成变量，保留构图、节奏和表现手法。</p>
            <label className="rm-template-label">
                <span>模板名称</span>
                <Input aria-label="模板名称" value={name} maxLength={120} disabled={busy} onChange={(event) => setName(event.target.value)} />
            </label>
            <div className="rm-template-row">
                <span className="rm-template-note">插入{target === -1 ? "总提示词" : target === -2 ? "风格" : target === -3 ? "连续性要求" : "第 " + (target + 1) + " 项"}</span>
                {slotSuggestions.map((key) => (
                    <Button key={key} size="small" disabled={busy} onClick={() => insert(key)}>
                        {key}
                    </Button>
                ))}
            </div>
            <label className="rm-template-label">
                <span>总提示词</span>
                <Input.TextArea aria-label="模板总提示词" autoSize={{ minRows: 3, maxRows: 8 }} value={plan.prompt} disabled={busy} onFocus={() => setTarget(-1)} onChange={(event) => changePrompt(-1, event.target.value)} />
            </label>
            <p className="rm-template-note">可输入 {"{{场景}}"} 等变量，同名变量只需填写一次。</p>
            <label className="rm-template-label">
                <span>{plan.kind === "text" ? "写作结构" : "整体风格"}</span>
                <Input.TextArea aria-label="模板风格" autoSize={{ minRows: 1, maxRows: 4 }} value={plan.style} disabled={busy} onFocus={() => setTarget(-2)} onChange={(event) => changePrompt(-2, event.target.value)} />
            </label>
            {(plan.kind === "video" || plan.continuity !== undefined) && (
                <label className="rm-template-label">
                    <span>连续性要求</span>
                    <Input.TextArea aria-label="连续性要求" autoSize={{ minRows: 1, maxRows: 4 }} disabled={busy} value={plan.continuity} onFocus={() => setTarget(-3)} onChange={(event) => changePrompt(-3, event.target.value)} />
                </label>
            )}
            {plan.shots.length > 0 && (
                <div className="rm-template-edit-list">
                    {plan.shots.map((shot, index) => (
                        <label className="rm-template-label" key={shot.id + "-" + index}>
                            <span>
                                {index + 1} · {shot.title}
                                {shot.durationMs ? " · " + shot.durationMs / 1000 + " 秒" : ""}
                            </span>
                            <Input.TextArea aria-label={"第 " + (index + 1) + " 项提示词"} rows={2} value={shot.prompt} disabled={busy} onFocus={() => setTarget(index)} onChange={(event) => changePrompt(index, event.target.value)} />
                        </label>
                    ))}
                </div>
            )}
            <div className="rm-template-row">
                {template.slots.length > 0 && <span className="rm-template-note">统一替换变量</span>}
                {template.slots.map((key) => (
                    <Select
                        key={key}
                        size="small"
                        disabled={busy}
                        className="rm-template-slot"
                        aria-label={"替换全部" + key + "变量"}
                        value={key}
                        options={[...new Set([key, ...slotSuggestions])].map((value) => ({ value, label: value }))}
                        onChange={(value: string) => setPlan(fillTemplatePlan(plan, { [key]: "{{" + value + "}}" }))}
                    />
                ))}
            </div>
            {issue && (
                <p role="alert" className="rm-template-note">
                    {issue}
                </p>
            )}
            <div className="rm-template-actions">
                <Button disabled={busy} onClick={onCancel}>
                    取消
                </Button>
                {editor.base && (
                    <Button disabled={busy || !!issue} onClick={() => onSave({ name: name.trim(), template })}>
                        另存为新模板
                    </Button>
                )}
                <Button type="primary" icon={<Save size={15} />} loading={busy} disabled={!!issue} onClick={() => onSave({ name: name.trim(), template, base: editor.base })}>
                    {editor.base ? "保存新版本" : "保存模板"}
                </Button>
            </div>
        </div>
    );
}

function TemplateDetail({
    record,
    busy,
    onFilling,
    onEdit,
    onDelete,
    onSave,
    onUse,
    onBatch,
}: {
    record: RecordItem;
    busy: boolean;
    onFilling: (editing: boolean) => void;
    onEdit: (editor: Editor) => void;
    onDelete: (record: RecordItem) => void;
    onSave: (value: Editor) => void;
    onUse: Props["onUse"];
    onBatch: () => void;
}) {
    const [history, setHistory] = useState(false);
    const [version, setVersion] = useState<number>();
    const [values, setValues] = useState<Fields>({});
    useEffect(() => {
        onFilling(Object.keys(values).length > 0);
        return () => onFilling(false);
    }, [values, onFilling]);
    const versions = useQuery({
        queryKey: ["creative-library", getActiveUserScope(), "template", record.id, "versions", record.version],
        queryFn: ({ signal }) => listCreativeVersions<RemakeTemplate>(record.id, signal),
        enabled: history,
    });
    const selected = history && version ? versions.data?.find((row) => row.version === version && validRecord(row)) : record;
    const displayed = selected ?? record;
    const previous = Boolean(selected && selected.version !== record.version);
    const data = selected && reusableTemplate(selected.data);
    const issue = data ? slotIssue(data.slots, values) : "版本无法读取";
    const plan = data && fillTemplatePlan(data.plan, values);
    const editor = selected && data && { name: selected.name, template: data };
    return (
        <div className="rm-template-panel">
            <div className="rm-template-heading rm-template-title">
                <div>
                    <h3>{displayed.name}</h3>
                    <p className="rm-template-note">
                        {displayed.data.origin === "commerce" ? "电商影棚" : "智能复刻"} · {describe(displayed.data.plan)} · v{displayed.version}
                    </p>
                </div>
                <div className="rm-template-row">
                    <Button
                        size="small"
                        icon={<History size={14} />}
                        aria-pressed={history}
                        disabled={busy}
                        onClick={() => {
                            setHistory(!history);
                            setVersion(undefined);
                            setValues({});
                        }}
                    >
                        版本
                    </Button>
                    <Button size="small" icon={<Copy size={14} />} disabled={busy || !editor} onClick={() => editor && onEdit({ ...editor, name: editor.name + " 副本" })}>
                        复制
                    </Button>
                    {!previous && (
                        <Button size="small" icon={<Pencil size={14} />} disabled={busy || !editor} title="编辑名称和提示词" onClick={() => editor && onEdit({ ...editor, base: record })}>
                            编辑
                        </Button>
                    )}
                    {!previous && (
                        <Popconfirm title="删除模板及其所有版本？" description="已生成的作品会保留。" okText="删除" cancelText="取消" okButtonProps={{ danger: true }} onConfirm={() => onDelete(record)}>
                            <Button size="small" danger type="text" aria-label="删除模板" icon={<Trash2 size={15} />} disabled={busy} />
                        </Popconfirm>
                    )}
                </div>
            </div>
            {history && (
                <div className="rm-template-row">
                    <Select
                        aria-label="选择模板版本"
                        className="rm-template-version"
                        value={version ?? record.version}
                        disabled={busy}
                        loading={versions.isFetching}
                        onChange={(next: number) => {
                            setVersion(next);
                            setValues({});
                        }}
                        options={(versions.data || [record]).map((row) => ({ value: row.version, label: "v" + row.version + " · " + new Date(row.updatedAt).toLocaleString(), disabled: !validRecord(row) }))}
                    />
                    {previous && (
                        <Popconfirm title="恢复为新版本？" description="原有版本保留，可随时查看。" okText="恢复" cancelText="取消" onConfirm={() => editor && onSave({ ...editor, base: record })}>
                            <Button disabled={busy || !editor} icon={<RotateCcw size={15} />}>
                                恢复此版本
                            </Button>
                        </Popconfirm>
                    )}
                    {versions.isError && <Button onClick={() => void versions.refetch()}>读取失败，重试</Button>}
                </div>
            )}
            {data && plan && selected ? (
                <>
                    {data.slots.length > 0 && (
                        <section className="rm-template-section">
                            <h4>替换内容</h4>
                            <SlotFields keys={data.slots} values={values} onChange={setValues} />
                        </section>
                    )}
                    <section className="rm-template-section">
                        <h4>套用预览</h4>
                        <Preview plan={plan} />
                    </section>
                    <div className="rm-template-actions">
                        {issue && (
                            <p className="rm-template-note" role="status">
                                {issue}
                            </p>
                        )}
                        {!previous && batchSlot(data) && (
                            <Button icon={<Layers size={15} />} disabled={busy} onClick={onBatch}>
                                批量复刻
                            </Button>
                        )}
                        <Button type="primary" icon={<ArrowRight size={15} />} disabled={busy || Boolean(issue)} onClick={() => onUse({ source: { kind: data.kind, name: selected.name }, original: data.plan, plan })}>
                            套用并编辑
                        </Button>
                    </div>
                </>
            ) : (
                <Callout tone="warning">版本已更新，请重新选择。</Callout>
            )}
        </div>
    );
}

function batchSlot(template: RemakeTemplate) {
    if (template.kind === "text") return;
    if (template.slots.includes("商品")) return "商品";
    if (template.slots.includes("主体")) return "主体";
}

function TemplateBatch({ items, initial, onBatch, uploading, setUploading }: { items: RecordItem[]; initial?: Props["initial"]; onBatch: Props["onBatch"]; uploading: boolean; setUploading: (busy: boolean) => void }) {
    const [ids, setIds] = useState<string[]>(initial?.templateIds ?? []);
    const [products, setProducts] = useState<Product[]>(initial?.products ?? []);
    const [values, setValues] = useState<Fields>({});
    const available = items.map((item) => ({ ...item, data: reusableTemplate(item.data) })).filter((item) => batchSlot(item.data));
    const chosen = ids.flatMap((id) => available.find((item) => item.id === id) || []);
    const kind = chosen[0]?.data.kind;
    const keys = [...new Set(chosen.flatMap((row) => row.data.slots.filter((key) => key !== batchSlot(row.data))))];
    const issue = () => {
        if (!ids.length) return "请先选用带有商品或主体变量的模板";
        if (chosen.length !== ids.length) return "有模板已失效或不支持批量，请移除并重新选择";
        if (chosen.some((item) => item.data.kind !== kind)) return "图片和视频模板请分开制作";
        if (ids.length > 1 && products.length > 1) return "多个模板只能搭配一件商品，请减少商品或模板";
        if (!products.length) return "请至少添加一件商品";
        if (products.some((p) => !p.resourceId || !p.name.trim() || /{{|}}/.test(p.name))) return "请核对商品主图和名称，商品名中不能包含变量";
        return slotIssue(keys, values);
    };
    const warning = issue();
    const next = () => {
        if (uploading || warning) return;
        const templates = chosen.map((row) => {
            const field = batchSlot(row.data)!;
            const data = reusableTemplate(row.data);
            const plan = fillTemplatePlan(data.plan, { ...values, [field]: "{{商品}}" });
            return { ...row, data: { ...data, plan, slots: ["商品"] } };
        });
        onBatch({ templates, products: products.map((product) => ({ ...product, name: product.name.trim() })) });
    };
    const count = products.length * chosen.length;
    return (
        <div className="rm-template-panel">
            <div className="rm-template-heading rm-template-title">
                <h3>批量复刻</h3>
                <span className="rm-template-note">一套模板配多件商品，或一件商品配多套模板</span>
            </div>
            <label className="rm-template-label">
                <span>选择模板</span>
                <Select
                    mode="multiple"
                    allowClear
                    aria-label="批量模板"
                    placeholder="选择图片或视频模板"
                    disabled={uploading}
                    value={ids}
                    onChange={setIds}
                    showSearch={{ optionFilterProp: "label" }}
                    options={available.map((row) => ({ value: row.id, label: labels[row.data.kind] + " · " + row.name + " · v" + row.version, disabled: !!kind && row.data.kind !== kind && !ids.includes(row.id) }))}
                />
            </label>
            <SlotFields keys={keys} values={values} onChange={setValues} />
            <div className="rm-template-row">
                <h4>商品主图</h4>
                <span className="rm-template-note">每张图片对应一件商品</span>
            </div>
            <ProductInputs value={products} onChange={setProducts} onBusyChange={setUploading} maxCount={ids.length > 1 ? 1 : undefined} />
            <div className="rm-template-actions">
                <p className="rm-template-note" role="status">
                    {uploading ? "正在准备商品图片" : warning || chosen.length + " 个模板 × " + products.length + " 件商品，共 " + count + " 组。下一步将预览并估价。"}
                </p>
                <Button type="primary" disabled={uploading || !!warning} onClick={next} icon={<ArrowRight size={15} />}>
                    预览批次
                </Button>
            </div>
        </div>
    );
}

/** 个人模板工作台。独立保存带版本的结构，套用时只改本次创作。 */
export function TemplateLibrary(props: Props) {
    const scope = getActiveUserScope();
    return <Library key={scope} {...props} scope={scope} />;
}

function Library({ scope, draft, initial, startSaving, onUse, onBatch }: Props & { scope: string }) {
    const { message } = App.useApp();
    const cache = useQueryClient();
    const queryKey = ["creative-library", scope, "template"];
    const [mode, setMode] = useState<"single" | "batch">(!(draft && startSaving) && initial?.products.length ? "batch" : "single");
    const [selection, setSelection] = useState(initial?.templateIds.at(0));
    const [batch, setBatch] = useState(initial);
    const [filter, setFilter] = useState("");
    const [busy, setBusy] = useState(false);
    const [uploading, setUploading] = useState(false);
    const [editor, setEditor] = useState<Editor | undefined>(() => (draft && startSaving ? startEditor(draft) : undefined));
    const [filling, setFilling] = useState(false);
    const library = useQuery({
        queryKey,
        queryFn: ({ signal }) => listCreativeRecords<RemakeTemplate>("template", signal),
        staleTime: 0,
        refetchOnWindowFocus: mode === "single" && !editor && !filling && !busy,
    });
    const locked = useRef(false);
    const rows = library.data ?? [];
    const items = rows.filter(validRecord);
    const filtered = items.filter((row) => (row.name + " " + labels[row.data.kind] + " " + row.data.slots.join(" ")).toLowerCase().includes(filter.trim().toLowerCase()));
    const current = filtered.find((row) => row.id === selection) || (filter || !selection ? filtered[0] : undefined);
    const disabled = busy || uploading || !!editor;
    const write = async (operation: () => Promise<void>) => {
        if (locked.current || getActiveUserScope() !== scope) return;
        locked.current = true;
        setBusy(true);
        try {
            await operation();
            void cache.invalidateQueries({ queryKey });
        } catch (error) {
            if (getActiveUserScope() === scope) {
                message.error(messageOf(error));
                void cache.invalidateQueries({ queryKey });
            }
        } finally {
            locked.current = false;
            setBusy(false);
        }
    };
    const save = (next: Editor) =>
        write(async () => {
            const data = reusableTemplate(next.template);
            const issue = templateIssue(next.name, data);
            if (issue) throw new Error(issue);
            const saved = await saveCreativeRecord({ kind: "template", name: next.name.trim(), data, id: next.base?.id, version: next.base?.version });
            if (getActiveUserScope() !== scope) return;
            cache.setQueryData<RecordItem[]>(queryKey, (old) => [saved, ...(old ?? []).filter((row) => row.id !== saved.id)]);
            setEditor(undefined);
            setSelection(saved.id);
            setFilter("");
            setMode("single");
            message.success("已保存模板 · v" + saved.version);
        });
    const remove = (record: RecordItem) =>
        write(async () => {
            await deleteCreativeRecord(record.id, record.version);
            if (getActiveUserScope() !== scope) return;
            cache.setQueryData<RecordItem[]>(queryKey, (old) => old?.filter((row) => row.id !== record.id));
            setSelection(undefined);
            message.success("模板已删除");
        });
    const chooseBatch = (id?: string) => {
        setBatch(id ? { templateIds: [id], products: [] } : undefined);
        setMode("batch");
    };
    const empty = !editor && (mode === "single" ? !filtered.length : !items.length && !batch);
    const searching = mode === "single" && !!filter.trim();
    return (
        <div className="rm-template-library">
            <CollectionToolbar
                label="模板库工具栏"
                trailing={
                    draft && (
                        <Button
                            icon={<Plus size={16} />}
                            disabled={disabled}
                            onClick={() => {
                                setMode("single");
                                setEditor(startEditor(draft));
                            }}
                        >
                            保存当前方案
                        </Button>
                    )
                }
            >
                <SegmentedControl
                    value={mode}
                    ariaLabel="模板模式"
                    disabled={disabled}
                    options={[
                        { value: "single", label: "我的模板", icon: <BookMarked size={15} /> },
                        { value: "batch", label: "批量复刻", icon: <Layers size={15} /> },
                    ]}
                    onChange={(value) => {
                        if (value === "batch") chooseBatch();
                        else setMode("single");
                    }}
                />
                {mode === "single" && <ListSearchInput className="rm-template-search" aria-label="搜索复刻模板" value={filter} onValueChange={setFilter} placeholder="搜索名称或变量" disabled={disabled} />}
            </CollectionToolbar>
            {library.isError && (
                <Callout
                    tone="error"
                    title="模板读取失败"
                    action={
                        <Button onClick={() => void library.refetch()} size="small">
                            重试
                        </Button>
                    }
                >
                    {messageOf(library.error)}
                </Callout>
            )}
            {rows.length > items.length && <Callout tone="warning">有 {rows.length - items.length} 份模板内容不完整，已跳过。</Callout>}
            {empty ? (
                library.isPending ? (
                    <div className="rm-template-loading" role="status" aria-label="加载模板">
                        <Spin />
                    </div>
                ) : (
                    !library.isError && <EmptyState className="rm-template-empty" icon={searching ? Search : BookMarked} title={searching ? "没有匹配的模板" : "暂无模板"} />
                )
            ) : mode === "batch" ? (
                <TemplateBatch items={items} initial={batch} uploading={uploading} setUploading={setUploading} onBatch={onBatch} />
            ) : (
                <div className="rm-template-grid">
                    {filtered.length > 0 && <TemplateList items={filtered} selected={editor ? undefined : current?.id} disabled={disabled} onSelect={setSelection} />}
                    {editor ? (
                        <TemplateEditor editor={editor} busy={busy} onSave={save} onCancel={() => setEditor(undefined)} />
                    ) : current ? (
                        <TemplateDetail key={current.id + ":" + current.version} record={current} busy={busy} onFilling={setFilling} onUse={onUse} onEdit={setEditor} onDelete={remove} onSave={save} onBatch={() => chooseBatch(current.id)} />
                    ) : (
                        <EmptyState className="rm-template-empty" icon={BookMarked} title="选中的模板不可用" />
                    )}
                </div>
            )}
        </div>
    );
}
