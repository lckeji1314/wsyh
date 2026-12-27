import { useState } from "react";
import { useInfiniteQuery } from "@tanstack/react-query";
import { Button, Select } from "antd";
import { Layers } from "lucide-react";
import { useNavigate } from "react-router";
import { SegmentedControl } from "@/components/ui/base/segmented-control/segmented-control";
import { AppModal } from "@/components/ui/product/app-modal";
import { getActiveUserScope } from "@/lib/user-scope";
import type { RemakeTemplate } from "@/lib/remake/types";
import type { CreativeRecord } from "@/services/api/creative-library";
import { listEcommerceProjectPage, projectDraft, type EcommerceDraft } from "@/services/api/ecommerce";

type Product = { resourceId: string; name: string };
type Template = CreativeRecord<RemakeTemplate>;
type Props = {
    draft: EcommerceDraft;
    projectId: string;
    templates: Template[];
    selected: Template;
    disabled: boolean;
};

function product(draft: EcommerceDraft): Product | undefined {
    const ref = draft.references.find((item) => item?.role === "primary");
    if (typeof ref?.resourceId === "string" && ref.resourceId) return { resourceId: ref.resourceId, name: (typeof draft.productName === "string" && draft.productName.trim()) || (typeof ref.name === "string" && ref.name.trim()) || "未命名商品" };
}

// 一个商品的多角度参考仍属于同一项。只传递所选商品名称、主图和模板编号，在独立复刻页重新报价。
export function CommerceRemakeBatch({ draft, projectId, templates, selected, disabled }: Props) {
    const navigate = useNavigate();
    const scope = getActiveUserScope();
    const [open, setOpen] = useState(false);
    const [mode, setMode] = useState<"products" | "templates">("products");
    const [productIds, setProductIds] = useState<string[]>([]);
    const [templateIds, setTemplateIds] = useState<string[]>([]);
    const current = product(draft);
    const supportsProduct = (item: Template) => item.data.slots.some((value) => value === "商品" || value === "主体");
    const projects = useInfiniteQuery({
        queryKey: ["commerce-batch", scope, projectId],
        initialPageParam: 1,
        queryFn: ({ pageParam }) => listEcommerceProjectPage(pageParam, 20),
        getNextPageParam: (last) => (last.page * last.pageSize < last.total ? last.page + 1 : undefined),
        enabled: open && mode === "products",
    });
    const available = new Map<string, Product>();
    for (const page of projects.data?.pages || []) {
        for (const item of page.projects) {
            if (item.id === projectId) continue;
            const preview = projectDraft(item, "preview");
            if (!preview) continue;
            const extra = product(preview);
            if (extra && extra.resourceId !== current?.resourceId && !available.has(extra.resourceId)) available.set(extra.resourceId, extra);
        }
    }
    const alternatives = templates.filter((t) => t.id !== selected.id && supportsProduct(t));
    const ids = mode === "products" ? productIds : templateIds;
    const extras = mode === "products" ? productIds.map((id) => available.get(id)).filter((item): item is Product => !!item) : [];
    const products = current ? [current, ...extras] : [];
    const chosen = [selected.id, ...(mode === "templates" ? templateIds.filter((id) => alternatives.some((t) => t.id === id)) : [])];
    const invalid = !current || !supportsProduct(selected) || disabled || !ids.length || products.length * chosen.length !== ids.length + 1 || (mode === "products" && (projects.isFetching || projects.isError));
    const next = () => {
        if (invalid || !current || getActiveUserScope() !== scope) return;
        const query = new URLSearchParams({ templateId: selected.id, productResourceId: current.resourceId });
        navigate("/remake?" + query, { state: { commerceBatch: { scope, products, templateIds: chosen } } });
    };
    return (
        <>
            <Button
                icon={<Layers size={15} />}
                disabled={disabled || !current || !supportsProduct(selected)}
                title={supportsProduct(selected) ? undefined : "批量套用需要模板包含商品或主体变量"}
                onClick={() => {
                    setProductIds([]);
                    setTemplateIds([]);
                    setOpen(true);
                }}
            >
                批量套用
            </Button>
            <AppModal title="批量套用模板" open={open} onCancel={() => setOpen(false)} onOk={next} okText="去智能复刻核对" okButtonProps={{ disabled: invalid }} cancelText="返回" centered>
                <div className="ecs-remake-section">
                    <SegmentedControl<"products" | "templates">
                        block
                        ariaLabel="批量组合"
                        value={mode}
                        options={[
                            { value: "products", label: "一套模板 · 多个商品" },
                            { value: "templates", label: "一个商品 · 多套模板" },
                        ]}
                        onChange={setMode}
                    />
                    <p>
                        已选 {current?.name} × {selected.name}
                    </p>
                    {mode === "products" ? (
                        <>
                            <Select
                                aria-label="添加其他商品"
                                mode="multiple"
                                placeholder="选择其他商品的主图"
                                value={productIds}
                                onChange={setProductIds}
                                showSearch={{ optionFilterProp: "label" }}
                                loading={projects.isFetching}
                                options={Array.from(available.values(), (p) => ({ label: p.name, value: p.resourceId }))}
                                notFoundContent={projects.isFetching ? "正在读取商品…" : "暂无其他带主图的商品"}
                            />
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
                            onChange={setTemplateIds}
                            showSearch={{ optionFilterProp: "label" }}
                            options={alternatives.map((t) => ({ label: t.name + " · v" + t.version, value: t.id }))}
                            notFoundContent="暂无其他同类型模板"
                        />
                    )}
                    <p className="ecs-note">
                        {products.length} 个商品 × {chosen.length} 套模板。只带入商品名称和主图，下一步核对内容和费用。本次不会提交生成任务。
                    </p>
                </div>
            </AppModal>
        </>
    );
}
