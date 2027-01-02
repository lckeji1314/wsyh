import { useEffect, useRef, useState } from "react";
import { useInfiniteQuery } from "@tanstack/react-query";
import { Button, Select } from "antd";
import { Layers } from "lucide-react";
import { useNavigate } from "react-router";
import { SegmentedControl } from "@/components/ui/base/segmented-control/segmented-control";
import { AppModal } from "@/components/ui/product/app-modal";
import { assertCurrentUserSession, captureUserSession, getActiveUserScope } from "@/lib/user-scope";
import type { RemakeTemplate } from "@/lib/remake/types";
import { listCreativeRecords, type CreativeRecord } from "@/services/api/creative-library";
import { listEcommerceProjectPage, projectDraft } from "@/services/api/ecommerce";
import { assertHandoffProject, assertHandoffReference, skuForHandoff, type CommerceHandoff } from "./handoff-identity";
import { labelOf, languages } from "./catalog";

type Product = { key: string; owner: CommerceHandoff; resourceId: string; name: string; language: string; label: string };
type Template = CreativeRecord<RemakeTemplate>;
type Props = CommerceHandoff & {
    skuId?: string;
    templates: Template[];
    selected: Template;
    disabled: boolean;
};

function product(owner: CommerceHandoff, skuId?: string): Product | undefined {
    const { draft, projectId, projectRevision, activeRoundId } = owner;
    const ref = draft.references.find((item) => item?.role === "primary");
    const sku = skuForHandoff(draft, skuId);
    const resourceId = sku ? sku.resourceId : ref?.resourceId;
    if (!resourceId || !projectId) return;
    const name = [draft.productName?.trim() || ref?.name?.trim() || "未命名商品", ...new Set([sku?.name, sku?.color, sku?.spec, sku?.modelNumber].filter(Boolean))].filter(Boolean).join(" · ");
    const language = draft.language;
    const key = JSON.stringify([projectId, projectRevision, activeRoundId, language, skuId, resourceId]);
    return { key, owner, resourceId, name, language, label: [name, sku ? "SKU" : "通用", labelOf(languages, language)].join(" · ") };
}

const templateKey = (item: Template) => JSON.stringify([item.id, item.version]);
const supportsProduct = (item: Template) => item.data.slots.some((value) => value === "商品" || value === "主体");

// /remake 用资源 ID 标识商品，模板中只接收名称和图片。保留项目、款式和语言到最后核对，遇到重图明确提示。
export function CommerceRemakeBatch(props: Props) {
    const { draft, projectId, projectRevision, activeRoundId, skuId, templates, selected, disabled } = props;
    const navigate = useNavigate();
    const scope = getActiveUserScope();
    const [open, setOpen] = useState(false);
    const [mode, setMode] = useState<"products" | "templates">("products");
    const [productIds, setProductIds] = useState<string[]>([]);
    const [templateIds, setTemplateIds] = useState<string[]>([]);
    const [error, setError] = useState("");
    const [checking, setChecking] = useState(false);
    const pending = useRef<AbortController | null>(null);
    useEffect(() => () => pending.current?.abort(), []);
    const owner = { draft, projectId, projectRevision, activeRoundId };
    let current: Product | undefined;
    let currentIssue = "";
    try {
        current = product(owner, skuId);
    } catch (cause) {
        currentIssue = cause instanceof Error ? cause.message : "所选款式缺少专属商品图";
    }
    const projects = useInfiniteQuery({
        queryKey: ["commerce-batch", scope, projectId],
        initialPageParam: 1,
        queryFn: ({ pageParam }) => listEcommerceProjectPage(pageParam, 20),
        getNextPageParam: (last) => (last.page * last.pageSize < last.total ? last.page + 1 : undefined),
        enabled: open && mode === "products",
    });
    const available = new Map<string, Product>();
    let unbound = 0;
    const add = (source: CommerceHandoff) => {
        for (const id of [undefined, ...source.draft.skus.map((s) => s.id)]) {
            try {
                const option = product(source, id);
                if (option && option.key !== current?.key) available.set(option.key, option);
            } catch {
                unbound++;
            }
        }
    };
    if (open && mode === "products") {
        add(owner);
        for (const page of projects.data?.pages || []) {
            for (const item of page.projects) {
                if (item.id === projectId) continue;
                const preview = projectDraft(item, "preview");
                if (preview) add({ projectId: item.id, projectRevision: item.revision, activeRoundId: item.activeRoundId, draft: preview });
            }
        }
    }
    const alternatives = templates.filter((t) => t.id !== selected.id && t.data.kind === selected.data.kind && supportsProduct(t));
    const ids = mode === "products" ? productIds : templateIds;
    const extras = mode === "products" ? productIds.map((id) => available.get(id)).filter((item): item is Product => !!item) : [];
    const products = current ? [current, ...extras] : [];
    const chosen = [selected, ...(mode === "templates" ? alternatives.filter((t) => templateIds.includes(templateKey(t))) : [])];
    const problem =
        products.length * chosen.length !== ids.length + 1
            ? "所选商品或模板版本已变化，请重新选择"
            : products.some((p) => /{{|}}/.test(p.name))
              ? "商品名与 SKU 名称不能包含模板变量，请先修改资料"
              : new Set(products.map((p) => p.resourceId)).size !== products.length
                ? "所选商品共用同一张图片，智能复刻无法区分。请为每个款式绑定不同专图或分批操作。"
                : products.some((p) => p.language !== current?.language)
                  ? "所选商品语言不同，请按语言分批套用"
                  : "";
    const invalid = !current || !supportsProduct(selected) || disabled || checking || !ids.length || !!problem || (mode === "products" && (projects.isFetching || projects.isError));
    const identity = JSON.stringify([scope, mode, products.map((p) => p.key), chosen.map(templateKey), disabled, open]);
    const latest = useRef(identity);
    latest.current = identity;
    const next = async () => {
        if (invalid || !current || pending.current || getActiveUserScope() !== scope) return;
        const controller = new AbortController();
        pending.current = controller;
        setChecking(true);
        setError("");
        try {
            const session = captureUserSession();
            const check = () => {
                controller.signal.throwIfAborted();
                assertCurrentUserSession(session);
                if (latest.current !== identity) throw new Error("商品或模板已变化，请重新选择");
            };
            const unique = [...new Map(products.map((item) => [item.owner.projectId, item.owner])).values()];
            for (let i = 0; i < unique.length; i += 3) {
                await Promise.all(unique.slice(i, i + 3).map((item) => assertHandoffProject(item, controller.signal)));
                check();
            }
            for (let i = 0; i < products.length; i += 3) {
                await Promise.all(products.slice(i, i + 3).map((item) => assertHandoffReference(item.resourceId, controller.signal)));
                check();
            }
            const library = await listCreativeRecords<RemakeTemplate>("template", controller.signal);
            check();
            if (chosen.some((t) => !library.some((v) => v.id === t.id && v.version === t.version && v.kind === "template" && v.data.kind === selected.data.kind && supportsProduct(v)))) throw new Error("模板已更新或不可用，请重新打开模板库");
            const query = new URLSearchParams({ templateId: selected.id, productResourceId: current.resourceId });
            navigate("/remake?" + query, { state: { commerceBatch: { scope, products: products.map(({ name, resourceId }) => ({ name, resourceId })), templateIds: chosen.map((t) => t.id) } } });
        } catch (cause) {
            if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : "未完成商品核对，请重新选择");
        } finally {
            pending.current = null;
            if (!controller.signal.aborted) setChecking(false);
        }
    };
    return (
        <>
            <Button
                icon={<Layers size={15} />}
                disabled={disabled || !current || !supportsProduct(selected)}
                title={currentIssue || (supportsProduct(selected) ? undefined : "批量套用需要模板包含商品或主体变量")}
                onClick={() => {
                    setProductIds([]);
                    setTemplateIds([]);
                    setError("");
                    setOpen(true);
                }}
            >
                批量套用
            </Button>
            <AppModal
                title="批量套用模板"
                open={open}
                onCancel={() => {
                    pending.current?.abort();
                    setChecking(false);
                    setOpen(false);
                }}
                confirmLoading={checking}
                onOk={next}
                okText="去智能复刻核对"
                okButtonProps={{ disabled: invalid }}
                cancelText="返回"
                centered
            >
                <div className="ecs-remake-section">
                    <SegmentedControl<"products" | "templates">
                        block
                        ariaLabel="批量组合"
                        value={mode}
                        options={[
                            { value: "products", label: "一套模板 · 多个商品" },
                            { value: "templates", label: "一个商品 · 多套模板" },
                        ]}
                        disabled={checking}
                        onChange={(v) => {
                            setMode(v);
                            setError("");
                        }}
                    />
                    <p>
                        已选 {current?.label} × {selected.name}
                    </p>
                    {mode === "products" ? (
                        <>
                            <Select
                                aria-label="添加其他商品"
                                mode="multiple"
                                placeholder="选择商品主图或独立 SKU 专图"
                                value={productIds}
                                disabled={checking}
                                onChange={(v) => {
                                    setProductIds(v);
                                    setError("");
                                }}
                                showSearch={{ optionFilterProp: "label" }}
                                loading={projects.isFetching}
                                options={Array.from(available.values(), (p) => ({ label: p.label, value: p.key }))}
                                notFoundContent={projects.isFetching ? "正在读取商品…" : "暂无其他带主图的商品"}
                            />
                            {unbound > 0 && <p className="ecs-note">另有 {unbound} 款未绑定有效专图，请先在商品资料中核对。</p>}
                            {projects.isError ? (
                                <Button onClick={() => void (projects.isFetchNextPageError ? projects.fetchNextPage() : projects.refetch())}>读取商品失败，重试</Button>
                            ) : (
                                projects.hasNextPage && (
                                    <Button type="text" loading={projects.isFetching} onClick={() => void projects.fetchNextPage()}>
                                        加载更多商品
                                    </Button>
                                )
                            )}
                        </>
                    ) : (
                        <Select
                            aria-label="添加其他模板"
                            mode="multiple"
                            placeholder="选择更多同类型模板"
                            value={templateIds}
                            disabled={checking}
                            onChange={(v) => {
                                setTemplateIds(v);
                                setError("");
                            }}
                            showSearch={{ optionFilterProp: "label" }}
                            options={alternatives.map((t) => ({ label: t.name + " · v" + t.version, value: templateKey(t) }))}
                            notFoundContent="暂无其他同类型模板"
                        />
                    )}
                    <p className="ecs-note">
                        {products.length} 个商品 × {chosen.length} 套模板。只带入商品名称、款式信息和所选图片。智能复刻不继承语言设置，请在下一步核对文案语言与费用。本次不会提交生成任务。
                    </p>
                    {(error || problem) && <p role="alert">{error || problem}</p>}
                </div>
            </AppModal>
        </>
    );
}
